/**
 * External mention facts for a Raft message sent to a Feishu pair (design
 * "飞书 bridge MVP" 5.2, 6.2; F5a; peng #botiverse-raft-IM-bridge:#73).
 *
 * Slack records a picked member against the pair's audience snapshot (one
 * revision for the whole member list). Feishu has none: its member sync (F4b)
 * keeps one addressability row per member, each with its own revisions. So a
 * Feishu fact is recorded member by member, in the message's own transaction:
 *
 * - the pair is locked and rechecked in the member sync's order (registration
 *   and install FOR SHARE, then the binding): active, this connection;
 * - only a member the author picked (its projection id), whose label is
 *   written as a structured mention in the text (Raft's own rule, which also
 *   reads non-Latin names such as `@张三`); a bare name never picks anyone;
 * - that member's latest row of this registration, install, tenant, group,
 *   binding and both epochs, which must be `active` and fresh now
 *   (`observed_at <= now < expires_at`): a newer `removed` or expired row
 *   never falls back to an older active one; the actor must be this
 *   registration's person, active;
 * - the fact keeps that row's own two revisions.
 *
 * A member that does not qualify gets no fact: the message is committed and
 * that `@label` stays text (5.3). Nothing is recorded while `feishu_bridge_v0`
 * is off for the server (Tenny #73).
 */
import { structuredRaftMentionRanges } from "@botiverse/raft-shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import type { Database, DatabaseExecutor } from "../db/index";
import {
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
} from "../db/schema";
import { insertExternalMentionFact } from "./externalProjectionService";
import { evaluateFeatureFlag, FEISHU_BRIDGE_FEATURE_FLAG_KEY } from "./featureFlagService";

export interface FeishuMentionFactBinding {
  id: string;
  registrationId: string;
  installId: string;
  connectionEpoch: number;
  bindingEpoch: number;
  providerConversationId: string;
}

export interface FeishuMentionScope {
  registrationId: string;
  installId: string;
  tenantKey: string;
  bindingId: string;
  bindingEpoch: number;
  connectionEpoch: number;
  conversationId: string;
}

export interface FeishuMentionableMember {
  projectionId: string;
  openId: string;
  memberRevision: number;
  contextRevision: number;
  observedAt: Date;
  expiresAt: Date;
}

/**
 * The members among `projectionIds` that may be a real mention now, in exactly this pair and generation: each
 * one's latest own row (this registration, install, tenant, group, binding, both epochs; by context revision), which
 * must be `active` with `observed_at <= now < expires_at`, and an actor of this registration that is a person,
 * active and not deactivated. A newer `removed` or expired row never falls back to an older active one. The one
 * rule for recording a fact and for rendering a send (peng, Tenny #73).
 *
 * `lock`: FOR SHARE, actors first in open_id byte order, then their rows by projection: the member sync's order
 * (actors, then addressability; F4b), so the two never wait on each other in a cycle.
 */
export async function feishuMentionableMembers(executor: DatabaseExecutor, input: {
  scope: FeishuMentionScope;
  projectionIds: readonly string[];
  now: Date;
  lock?: boolean;
}): Promise<Map<string, FeishuMentionableMember>> {
  const { scope } = input;
  const ids = [...new Set(input.projectionIds)];
  if (ids.length === 0) return new Map();
  const actorQuery = executor.select().from(externalActorProjections).where(and(
    inArray(externalActorProjections.id, ids),
    eq(externalActorProjections.provider, "feishu"),
    eq(externalActorProjections.appRegistrationId, scope.registrationId),
    eq(externalActorProjections.installId, scope.installId),
    eq(externalActorProjections.workspaceId, scope.tenantKey),
  )).orderBy(sql`${externalActorProjections.externalActorId} COLLATE "C"`);
  const actors = input.lock ? await actorQuery.for("share") : await actorQuery;
  if (actors.length === 0) return new Map();
  const rowQuery = executor.select().from(externalAddressabilityProjections).where(and(
    inArray(externalAddressabilityProjections.projectionId, actors.map((actor) => actor.id)),
    eq(externalAddressabilityProjections.provider, "feishu"),
    eq(externalAddressabilityProjections.appRegistrationId, scope.registrationId),
    eq(externalAddressabilityProjections.installId, scope.installId),
    eq(externalAddressabilityProjections.workspaceId, scope.tenantKey),
    eq(externalAddressabilityProjections.connectionEpoch, scope.connectionEpoch),
    eq(externalAddressabilityProjections.bindingId, scope.bindingId),
    eq(externalAddressabilityProjections.bindingEpoch, scope.bindingEpoch),
    eq(externalAddressabilityProjections.conversationId, scope.conversationId),
  )).orderBy(
    externalAddressabilityProjections.projectionId,
    desc(externalAddressabilityProjections.contextRevision),
    desc(externalAddressabilityProjections.id),
  );
  const rows = input.lock ? await rowQuery.for("share") : await rowQuery;
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.projectionId)) latest.set(row.projectionId, row);
  const members = new Map<string, FeishuMentionableMember>();
  for (const actor of actors) {
    const row = latest.get(actor.id);
    if (!row || row.state !== "active" || row.observedAt > input.now || row.expiresAt <= input.now) continue;
    if (actor.actorKind !== "human" || actor.state !== "active" || actor.deactivated) continue;
    members.set(actor.id, {
      projectionId: actor.id, openId: actor.externalActorId, memberRevision: row.memberRevision,
      contextRevision: row.contextRevision, observedAt: row.observedAt, expiresAt: row.expiresAt,
    });
  }
  return members;
}

/** The facts recorded, as the message payload shows them (`external` mentions). */
export async function recordFeishuMentionFacts(input: {
  executor: DatabaseExecutor;
  serverId: string;
  messageId: string;
  content: string;
  binding: FeishuMentionFactBinding;
  /**
   * `span`: an `@` mention the server read from the body (imMemberMentionService), where `name` is the
   * label as written there; the fact records that place. Without it, a picked member whose `@label` the
   * text writes as a structured mention, with no place recorded.
   */
  mentions: readonly { id: string; name: string; span?: { start: number; end: number } }[];
  now: Date;
  resolutionReason?: "explicit_projection" | "unique_dangling_handle";
}): Promise<Array<{ type: "external"; id: string; name: string }>> {
  const { executor, binding } = input;
  if (input.mentions.length === 0) return [];
  if (!(await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId: input.serverId }, executor as Database)).enabled) return [];
  const [registration] = await executor.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations).where(and(
    eq(externalAppRegistrations.id, binding.registrationId),
    eq(externalAppRegistrations.provider, "feishu"),
    eq(externalAppRegistrations.state, "active"),
  )).for("share").limit(1);
  if (!registration) return [];
  const [install] = await executor.select({ tenantKey: externalAppInstalls.providerAuthorityId }).from(externalAppInstalls).where(and(
    eq(externalAppInstalls.id, binding.installId),
    eq(externalAppInstalls.registrationId, binding.registrationId),
    eq(externalAppInstalls.state, "active"),
    eq(externalAppInstalls.connectionEpoch, binding.connectionEpoch),
  )).for("share").limit(1);
  if (!install?.tenantKey) return [];
  const tenantKey = install.tenantKey;
  const [pair] = await executor.select({ id: externalChannelBindings.id }).from(externalChannelBindings).where(and(
    eq(externalChannelBindings.id, binding.id),
    eq(externalChannelBindings.state, "active"),
    eq(externalChannelBindings.bindingEpoch, binding.bindingEpoch),
    eq(externalChannelBindings.connectionEpoch, binding.connectionEpoch),
    eq(externalChannelBindings.providerConversationId, binding.providerConversationId),
  )).for("share").limit(1);
  if (!pair) return [];

  // The picks with a label written as a structured mention, in the text's order; locked in the sync's order.
  const picks: Array<{ id: string; label: string; span?: { start: number; end: number } }> = [];
  for (const mention of input.mentions) {
    if (picks.some((pick) => pick.id === mention.id)) continue;
    if (mention.span) {
      if (input.content.slice(mention.span.start, mention.span.end) !== mention.name || !mention.name) continue;
      picks.push({ id: mention.id, label: mention.name, span: mention.span });
      continue;
    }
    const label = mention.name.trim();
    if (!label || structuredRaftMentionRanges(input.content, label).length === 0) continue;
    picks.push({ id: mention.id, label });
  }
  const members = await feishuMentionableMembers(executor, {
    scope: {
      registrationId: binding.registrationId, installId: binding.installId, tenantKey, bindingId: binding.id,
      bindingEpoch: binding.bindingEpoch, connectionEpoch: binding.connectionEpoch, conversationId: binding.providerConversationId,
    },
    projectionIds: picks.map((pick) => pick.id),
    now: input.now,
    lock: true,
  });
  const recorded: Array<{ type: "external"; id: string; name: string }> = [];
  for (const pick of picks) {
    const member = members.get(pick.id);
    if (!member) continue;
    await insertExternalMentionFact({
      executor,
      messageId: input.messageId,
      fact: {
        projectionId: member.projectionId,
        provider: "feishu",
        appRegistrationId: binding.registrationId,
        installId: binding.installId,
        workspaceId: tenantKey,
        externalActorId: member.openId,
        connectionEpoch: binding.connectionEpoch,
        bindingId: binding.id,
        bindingEpoch: binding.bindingEpoch,
        conversationId: binding.providerConversationId,
        memberRevision: member.memberRevision,
        contextRevision: member.contextRevision,
        freshnessObservedAt: member.observedAt.toISOString(),
        freshnessExpiresAt: member.expiresAt.toISOString(),
        handleAtSendTime: pick.label,
        resolutionReason: input.resolutionReason ?? "explicit_projection",
      },
      ...(pick.span ? { span: pick.span } : {}),
    });
    recorded.push({ type: "external", id: member.projectionId, name: pick.label });
  }
  return recorded;
}
