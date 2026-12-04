/**
 * End-to-end Android FCM reachability probe (#proj-mobile:#379,
 * docs/contracts/notifications.md §3.1, §4.3).
 *
 * `POST /api/push/registrations/:installationId/probe` sends one silent
 * data-only FCM message (`{ type: "probe", probeId }`, `NORMAL`, `ttl: 0s`)
 * directly through `fcmTransport.send` — outside any DB transaction and never
 * through `notification_outbox`. Only `status: "sent"` tells the Android app
 * to start its 15 s receive timer; every non-delivery (`provider_not_configured`,
 * `rate_limited`, `token_unregistered`, `timeout`, `provider_error`) answers
 * `status: "not_sent"` with a closed `reason`, so the client never mistakes
 * server/provider/rate-limit issues for FCM being unreachable on the device.
 */
import { and, eq, isNull } from "drizzle-orm";
import { currentTimeMs, MOBILE_FCM_PROBE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../../db/index";
import { pushRegistrations, sessionFamilies } from "../../db/schema";
import { fcmReachabilityProbesTotal, observeMetricSafely } from "../../metrics";
import { serializeErrorForLog } from "../../tracing/safeErrorLog";
import { addTraceEvent } from "../../tracing/semanticTrace";
import { traceIdentityHash } from "../../tracing/traceIdentity";
import { evaluateFeatureFlag } from "../featureFlagService";
import { FcmDeliveryError, FcmRequestTimeoutError } from "../fcmPushProvider";
import { createFixedWindowCounter } from "../fixedWindowRateLimit";
import { revokePushRegistration } from "../pushService";
import { fcmProbeMessage, fcmTransport } from "./transports/fcm";
import type { MobileRegistrationTarget } from "./types";

/** Burst limit: at most 3 probes per 10 minutes per (userId, installationId). */
export const FCM_PROBE_SHORT_LIMIT = 3;
export const FCM_PROBE_SHORT_WINDOW_SECONDS = 10 * 60;

/** Daily limit: at most 12 probes per 24 hours per (userId, installationId). */
export const FCM_PROBE_DAILY_LIMIT = 12;
export const FCM_PROBE_DAILY_WINDOW_SECONDS = 24 * 60 * 60;

export type FcmProbeNotSentReason =
  | "provider_not_configured"
  | "rate_limited"
  | "token_unregistered"
  | "timeout"
  | "provider_error";

export type FcmProbeResult =
  | {
      ok: true;
      probeId: string;
      status: "sent";
    }
  | {
      ok: true;
      probeId: string;
      status: "not_sent";
      reason: FcmProbeNotSentReason;
      reRegister?: true;
      retryAfterSeconds?: number;
    };

export type FcmProbeOutcome =
  | { kind: "not_found" }
  | { kind: "probed"; result: FcmProbeResult };

export type FcmProbeRateAdmission =
  | { admitted: true }
  | { admitted: false; window: "short" | "daily"; retryAfterSeconds: number };

const rateCounter = createFixedWindowCounter();

let clockNowMs: () => number = () => currentTimeMs();

/** Tests only: override the probe clock (rate-limit windows and duration). */
export function __setFcmProbeClockForTests(clock: (() => number) | null): void {
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
    throw new Error("FCM probe clock hooks are test-only");
  }
  clockNowMs = clock ?? (() => currentTimeMs());
}

/** Tests only: forget in-process rate-limit counts. */
export function __resetFcmProbeLimitsForTests(): void {
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
    throw new Error("FCM probe limit hooks are test-only");
  }
  rateCounter.clear();
}

/**
 * User-scoped rollout flag `mobile_fcm_probe_v0`. Missing flag or evaluation
 * error reads as off so the route behaves identically to an older server (404).
 */
export async function isMobileFcmProbeEnabled(
  userId: string,
  executor: DatabaseExecutor = getDb(),
): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({
      key: MOBILE_FCM_PROBE_FEATURE_FLAG_KEY,
      userId,
      platform: "mobile",
    }, executor)).enabled === true;
  } catch (err) {
    console.warn(
      `[Push] ${MOBILE_FCM_PROBE_FEATURE_FLAG_KEY} evaluation failed; reading off`,
      serializeErrorForLog(err),
    );
    return false;
  }
}

/**
 * Shared Redis-backed dual-window rate limit per `(userId, installationId)`:
 * 3 probes per 10 minutes AND 12 probes per 24 hours. Checks the short window
 * first so rapid retries blocked by the 10-minute cap do not spend daily quota.
 */
export async function admitFcmProbeRate(
  userId: string,
  installationId: string,
  nowMs: number = clockNowMs(),
): Promise<FcmProbeRateAdmission> {
  // userId is a fixed UUID (no ':'), so `${userId}:${installationId}` is injective
  // even though installationId allows ':' characters.
  const shortAdmission = await rateCounter.admit(
    `slock:fcm-probe:short:${userId}:${installationId}`,
    FCM_PROBE_SHORT_LIMIT,
    FCM_PROBE_SHORT_WINDOW_SECONDS,
    nowMs,
  );
  if (!shortAdmission.admitted) {
    return { admitted: false, window: "short", retryAfterSeconds: shortAdmission.retryAfterSeconds };
  }
  const dailyAdmission = await rateCounter.admit(
    `slock:fcm-probe:daily:${userId}:${installationId}`,
    FCM_PROBE_DAILY_LIMIT,
    FCM_PROBE_DAILY_WINDOW_SECONDS,
    nowMs,
  );
  if (!dailyAdmission.admitted) {
    return { admitted: false, window: "daily", retryAfterSeconds: dailyAdmission.retryAfterSeconds };
  }
  return { admitted: true };
}

function fcmErrorReason(err: unknown): string {
  if (err instanceof FcmDeliveryError) {
    if (err.reason) return err.reason.slice(0, 120);
    if (err.statusCode !== undefined) return `status_${err.statusCode}`;
  }
  return err instanceof Error ? err.name : "unknown_error";
}

function fcmErrorStatus(err: unknown): number | null {
  return err instanceof FcmDeliveryError && typeof err.statusCode === "number" ? err.statusCode : null;
}

function isFcmTimeoutError(err: unknown): boolean {
  if (err instanceof FcmRequestTimeoutError) return true;
  return err instanceof FcmDeliveryError && err.reason === "credential_exchange_failed:timeout";
}

function recordProbeObservation(input: {
  probeId: string;
  registrationId: string;
  installationId: string;
  appVersion: string | null;
  status: "sent" | "not_sent";
  reason: FcmProbeNotSentReason | null;
  durationMs: number;
  providerReason?: string | null;
  httpStatus?: number | null;
  rateLimitWindow?: "short" | "daily" | null;
}): void {
  observeMetricSafely(() => {
    fcmReachabilityProbesTotal.inc({
      status: input.status,
      reason: input.reason ?? "none",
    });
  });

  const installationIdHash = traceIdentityHash("installation_id_hash", input.installationId);
  addTraceEvent("push.fcm_probe", {
    probe_id: input.probeId,
    registration_id: input.registrationId,
    ...(installationIdHash ? { installation_id_hash: installationIdHash } : {}),
    status: input.status,
    reason: input.reason,
    duration_ms: input.durationMs,
    app_version: input.appVersion?.slice(0, 64) ?? null,
    ...(input.providerReason !== undefined ? { provider_reason: input.providerReason } : {}),
    ...(input.httpStatus !== undefined ? { http_status: input.httpStatus } : {}),
    ...(input.rateLimitWindow !== undefined ? { rate_limit_window: input.rateLimitWindow } : {}),
  });
}

async function loadActiveFcmRegistrationForSession(
  input: { userId: string; sessionFamilyId: string; installationId: string },
  executor: DatabaseExecutor = getDb(),
): Promise<MobileRegistrationTarget | null> {
  // Ownership + session-family binding: must belong to this user, this active
  // session family, provider "fcm", and not be revoked. alertsEnabled and
  // osPermission intentionally do NOT block probing.
  const [row] = await executor
    .select({
      id: pushRegistrations.id,
      userId: pushRegistrations.userId,
      installationId: pushRegistrations.installationId,
      provider: pushRegistrations.provider,
      deviceToken: pushRegistrations.deviceToken,
      topic: pushRegistrations.topic,
      env: pushRegistrations.env,
      alertsEnabled: pushRegistrations.alertsEnabled,
      osPermission: pushRegistrations.osPermission,
      previewKeySet: pushRegistrations.previewKeySet,
      appVersion: pushRegistrations.appVersion,
    })
    .from(pushRegistrations)
    .innerJoin(sessionFamilies, and(
      eq(pushRegistrations.sessionFamilyId, sessionFamilies.id),
      isNull(sessionFamilies.revokedAt),
    ))
    .where(and(
      eq(pushRegistrations.installationId, input.installationId),
      eq(pushRegistrations.provider, "fcm"),
      eq(pushRegistrations.userId, input.userId),
      eq(pushRegistrations.sessionFamilyId, input.sessionFamilyId),
      isNull(pushRegistrations.revokedAt),
    ))
    .limit(1);

  if (!row || !row.userId) return null;
  return {
    ...row,
    userId: row.userId,
    previewKeySet: row.previewKeySet ?? 1,
  };
}

/**
 * Look up the caller's session-bound FCM registration and send one direct
 * reachability probe outside any DB transaction.
 */
export async function sendFcmReachabilityProbe(input: {
  userId: string;
  sessionFamilyId: string;
  installationId: string;
  probeId: string;
}): Promise<FcmProbeOutcome> {
  const target = await loadActiveFcmRegistrationForSession(input);
  if (!target) return { kind: "not_found" };

  if (!fcmTransport.isConfigured()) {
    recordProbeObservation({
      probeId: input.probeId,
      registrationId: target.id,
      installationId: target.installationId,
      appVersion: target.appVersion ?? null,
      status: "not_sent",
      reason: "provider_not_configured",
      durationMs: 0,
    });
    return {
      kind: "probed",
      result: {
        ok: true,
        probeId: input.probeId,
        status: "not_sent",
        reason: "provider_not_configured",
      },
    };
  }

  const nowMs = clockNowMs();
  const admission = await admitFcmProbeRate(input.userId, target.installationId, nowMs);
  if (!admission.admitted) {
    recordProbeObservation({
      probeId: input.probeId,
      registrationId: target.id,
      installationId: target.installationId,
      appVersion: target.appVersion ?? null,
      status: "not_sent",
      reason: "rate_limited",
      durationMs: 0,
      rateLimitWindow: admission.window,
    });
    return {
      kind: "probed",
      result: {
        ok: true,
        probeId: input.probeId,
        status: "not_sent",
        reason: "rate_limited",
        retryAfterSeconds: admission.retryAfterSeconds,
      },
    };
  }

  const startedAt = clockNowMs();
  try {
    const sendResult = await fcmTransport.send(target, fcmProbeMessage(input.probeId));
    const durationMs = Math.max(0, clockNowMs() - startedAt);
    if (sendResult.status === "sent") {
      recordProbeObservation({
        probeId: input.probeId,
        registrationId: target.id,
        installationId: target.installationId,
        appVersion: target.appVersion ?? null,
        status: "sent",
        reason: null,
        durationMs,
      });
      return {
        kind: "probed",
        result: {
          ok: true,
          probeId: input.probeId,
          status: "sent",
        },
      };
    }

    const reason: FcmProbeNotSentReason = sendResult.reason === "provider_not_configured"
      ? "provider_not_configured"
      : "provider_error";
    recordProbeObservation({
      probeId: input.probeId,
      registrationId: target.id,
      installationId: target.installationId,
      appVersion: target.appVersion ?? null,
      status: "not_sent",
      reason,
      durationMs,
      providerReason: sendResult.reason ?? null,
    });
    return {
      kind: "probed",
      result: {
        ok: true,
        probeId: input.probeId,
        status: "not_sent",
        reason,
      },
    };
  } catch (err) {
    const durationMs = Math.max(0, clockNowMs() - startedAt);
    const providerReason = fcmErrorReason(err);
    const httpStatus = fcmErrorStatus(err);

    if (fcmTransport.isTerminalTargetError(err)) {
      // Compare-and-swap on deviceToken so a concurrent re-registration that
      // already rotated the token is never revoked by an older probe error.
      await revokePushRegistration({
        registrationId: target.id,
        reason: providerReason,
        expectedDeviceToken: target.deviceToken,
      });
      recordProbeObservation({
        probeId: input.probeId,
        registrationId: target.id,
        installationId: target.installationId,
        appVersion: target.appVersion ?? null,
        status: "not_sent",
        reason: "token_unregistered",
        durationMs,
        providerReason,
        httpStatus,
      });
      return {
        kind: "probed",
        result: {
          ok: true,
          probeId: input.probeId,
          status: "not_sent",
          reason: "token_unregistered",
          reRegister: true,
        },
      };
    }

    const reason: FcmProbeNotSentReason = isFcmTimeoutError(err) ? "timeout" : "provider_error";
    console.warn(`[Push] FCM reachability probe failed: reason=${providerReason} status=${httpStatus ?? "none"}`);
    recordProbeObservation({
      probeId: input.probeId,
      registrationId: target.id,
      installationId: target.installationId,
      appVersion: target.appVersion ?? null,
      status: "not_sent",
      reason,
      durationMs,
      providerReason,
      httpStatus,
    });
    return {
      kind: "probed",
      result: {
        ok: true,
        probeId: input.probeId,
        status: "not_sent",
        reason,
      },
    };
  }
}
