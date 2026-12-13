/**
 * Support's read of one server's Feishu bridge (F7, ops:feishu-bridge-health; docs/operations/feishu-bridge.md):
 * what the connection, its pairs and its queues look like now, from the database only. It never calls Feishu,
 * never writes (the script's connections are read-only: default_transaction_read_only) and never acts as a person: no secret, no message
 * text, no Feishu-side identifier (App ID, user or chat id), only states, reason codes, Raft row ids, times and counts.
 *
 * Not in it, by design (peng #80):
 * - whether a group was checked recently: that marker lives in Redis per pair generation (24 h); the
 *   `slock_im_bridge_unverified_pairs` metric is the answer. The pair's own privacy proof (`privacy_fresh_until`,
 *   minutes long) is reported for what it is.
 * - a live group check: an owner or admin runs POST .../channel-pairs/preflight from their own session.
 */
import { and, eq, gte, inArray, sql } from "drizzle-orm";

import {
  externalAppIngressEndpoints,
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  externalInboundEvents,
  feishuIngressEvents,
} from "../db/schema";
import type { Database } from "../db/index";
import { createFeishuDeliveryAdmin, type FeishuDeliveryIssueKind } from "./feishuBridgeDeliveryAdmin";
import { listFeishuPairOutboundHolds, type FeishuPairOutboundHold } from "./feishuBridgeQueueSummary";

export interface FeishuBridgeHealthReport {
  serverId: string;
  connections: Array<{
    registrationId: string;
    registrationState: string;
    installId: string | null;
    installState: string | null;
    installStateReason: string | null;
    connectionEpoch: number | null;
    /**
     * When Feishu last answered the callback URL's challenge with the current keys; null while waiting, and for a
     * registration or endpoint that is no longer active (a disconnected connection keeps no proof).
     */
    callbackVerifiedAt: string | null;
  }>;
  pairs: Array<{
    bindingId: string;
    raftChannelId: string;
    state: string;
    stateReason: string | null;
    bindingEpoch: number;
    connectionEpoch: number;
    privacyClass: string | null;
    /** The pair's current privacy proof and until when (short-lived; not the daily group check). */
    privacyFreshUntil: string | null;
    /** As the channel's members see it (active pairs only). */
    outbound: FeishuPairOutboundHold | null;
  }>;
  /** F5b's problems, by kind, over every page and every channel. */
  deliveryIssues: Record<FeishuDeliveryIssueKind, number>;
  inbound: {
    /** The callback inbox (feishu_ingress_events) by state. */
    inbox: Record<string, number>;
    /** The shared queue (external_inbound_events, provider feishu) by status, for this server's registrations. */
    sharedQueue: Record<string, number>;
    /** Shared-queue rows that ended dead in the last 24 hours, by outcome reason. */
    deadLast24h: Record<string, number>;
  };
}

const countBy = (rows: Array<{ key: string | null; count: number }>) =>
  Object.fromEntries(rows.map((row) => [row.key ?? "(none)", Number(row.count)]));

export async function readFeishuBridgeHealth(db: Database, serverId: string, now: Date): Promise<FeishuBridgeHealthReport> {
  const executor = db;
  const registrations = await executor.select({
    id: externalAppRegistrations.id,
    state: externalAppRegistrations.state,
  }).from(externalAppRegistrations)
    .where(and(eq(externalAppRegistrations.ownerServerId, serverId), eq(externalAppRegistrations.provider, "feishu")))
    .orderBy(externalAppRegistrations.createdAt);
  const registrationIds = registrations.map((registration) => registration.id);
  const installs = registrationIds.length === 0 ? [] : await executor.select().from(externalAppInstalls)
    .where(and(eq(externalAppInstalls.serverId, serverId), inArray(externalAppInstalls.registrationId, registrationIds)));
  const endpoints = registrationIds.length === 0 ? [] : await executor.select({
    registrationId: externalAppIngressEndpoints.registrationId,
    urlVerifiedAt: externalAppIngressEndpoints.urlVerifiedAt,
    state: externalAppIngressEndpoints.state,
  }).from(externalAppIngressEndpoints).where(inArray(externalAppIngressEndpoints.registrationId, registrationIds));
  const connections = registrations.map((registration) => {
    // As the control plane reads it: the current (not revoked) install; an older revoked one only when there is no
    // current one. A reconnect starts a new install whose epoch may be lower than the revoked one's (peng #80).
    const ofRegistration = installs.filter((row) => row.registrationId === registration.id)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const install = ofRegistration.find((row) => row.state !== "revoked") ?? ofRegistration[0] ?? null;
    // Only a usable connection's proof: a disconnected registration (or a disabled endpoint) has none (peng #80).
    const endpoint = registration.state === "active"
      ? endpoints.find((row) => row.registrationId === registration.id && row.state === "active") ?? null
      : null;
    return {
      registrationId: registration.id,
      registrationState: registration.state,
      installId: install?.id ?? null,
      installState: install?.state ?? null,
      installStateReason: install?.stateReason ?? null,
      connectionEpoch: install?.connectionEpoch ?? null,
      callbackVerifiedAt: endpoint?.urlVerifiedAt?.toISOString() ?? null,
    };
  });

  const bindings = registrationIds.length === 0 ? [] : await executor.select().from(externalChannelBindings)
    .where(and(eq(externalChannelBindings.serverId, serverId), inArray(externalChannelBindings.registrationId, registrationIds)))
    .orderBy(externalChannelBindings.createdAt);
  const activeInstallIds = new Set(installs.filter((install) => install.state === "active").map((install) => install.id));
  const active = bindings.filter((binding) => binding.state === "active" && activeInstallIds.has(binding.installId));
  const holds = await listFeishuPairOutboundHolds(executor, active.map((binding) => binding.id));
  const pairs = bindings.map((binding) => ({
    bindingId: binding.id,
    raftChannelId: binding.channelId,
    state: binding.state,
    stateReason: binding.stateReason,
    bindingEpoch: binding.bindingEpoch,
    connectionEpoch: binding.connectionEpoch,
    privacyClass: binding.privacyClass,
    privacyFreshUntil: binding.privacyFreshUntil?.toISOString() ?? null,
    outbound: holds.get(binding.id) ?? null,
  }));

  const deliveryIssues = await createFeishuDeliveryAdmin({ db, now: () => now }).countIssues(serverId);

  const inbox = registrationIds.length === 0 ? {} : countBy(await executor.select({
    key: feishuIngressEvents.state, count: sql<number>`count(*)::int`,
  }).from(feishuIngressEvents).where(inArray(feishuIngressEvents.registrationId, registrationIds)).groupBy(feishuIngressEvents.state));
  const sharedScope = and(eq(externalInboundEvents.provider, "feishu"), inArray(externalInboundEvents.appRegistrationId, registrationIds));
  const sharedQueue = registrationIds.length === 0 ? {} : countBy(await executor.select({
    key: externalInboundEvents.status, count: sql<number>`count(*)::int`,
  }).from(externalInboundEvents).where(and(sharedScope, inArray(externalInboundEvents.status, ["queued", "processing"])))
    .groupBy(externalInboundEvents.status));
  const deadLast24h = registrationIds.length === 0 ? {} : countBy(await executor.select({
    key: externalInboundEvents.outcomeReason, count: sql<number>`count(*)::int`,
  }).from(externalInboundEvents).where(and(
    sharedScope,
    eq(externalInboundEvents.status, "dead"),
    gte(externalInboundEvents.updatedAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)),
  )).groupBy(externalInboundEvents.outcomeReason));

  return { serverId, connections, pairs, deliveryIssues, inbound: { inbox, sharedQueue, deadLast24h } };
}
