import assert from "node:assert/strict";
import {
  ACCOUNT_SENSITIVE_FAILED_TURN_CLASSES,
  AGENT_RECOVERY_CLEARED_FAILED_TURN_CLASSES,
  FAILED_TURN_FAILURE_CLASSES,
  FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
  isFailedTurnFailureClass,
  isFailedTurnQuotaResetElapsed,
  isFailedTurnRetryPermitted,
  isQuotaAutoResumeEligible,
  projectFailedTurnForViewer,
  RETRYABLE_FAILED_TURN_CLASSES,
} from "./failedTurnNotice";

test("#proj-runtime:#139 closed failure classes, quota auto-expiry, and retryability rules", () => {
  assert.equal(isFailedTurnFailureClass("OperationAbortedError"), false);
  assert.equal(isFailedTurnFailureClass("manager_action_required"), false);
  for (const cls of FAILED_TURN_FAILURE_CLASSES) {
    assert.equal(isFailedTurnFailureClass(cls), true, cls);
  }

  // Immediately retryable classes.
  for (const cls of RETRYABLE_FAILED_TURN_CLASSES) {
    assert.equal(isFailedTurnRetryPermitted({ failureClass: cls, resetsAt: null, blockerClearedAt: null }), true, cls);
  }

  // Non-retryable classes while active blocker stands.
  for (const cls of ["AuthError", "BillingError", "ModelConfigError", "InputTooLargeError", "MessageTooLargeError", "quota_exhausted"] as const) {
    assert.equal(isFailedTurnRetryPermitted({ failureClass: cls, resetsAt: null, blockerClearedAt: null }), false, cls);
  }

  // Quota exhausted auto-expires once resetsAt passes (instead of flipping to Retry),
  // unless a manager already cleared the blocker (e.g. switched models).
  const now = Date.parse("2026-12-02T12:00:00.000Z");
  assert.equal(isFailedTurnQuotaResetElapsed({ failureClass: "quota_exhausted", resetsAt: "2026-12-02T13:00:00.000Z", blockerClearedAt: null }, now), false);
  assert.equal(isFailedTurnQuotaResetElapsed({ failureClass: "quota_exhausted", resetsAt: "2026-12-02T12:00:00.000Z", blockerClearedAt: null }, now), true);
  assert.equal(isFailedTurnQuotaResetElapsed({ failureClass: "quota_exhausted", resetsAt: "2026-12-02T11:59:59.000Z", blockerClearedAt: null }, now), true);
  assert.equal(isFailedTurnQuotaResetElapsed({ failureClass: "quota_exhausted", resetsAt: null, blockerClearedAt: null }, now), false);
  assert.equal(isFailedTurnQuotaResetElapsed({ failureClass: "quota_exhausted", resetsAt: "2026-12-02T11:59:59.000Z", blockerClearedAt: "2026-12-02T11:50:00.000Z" }, now), false);
  assert.equal(isFailedTurnQuotaResetElapsed({ failureClass: "RateLimitError", resetsAt: "2026-12-02T11:59:59.000Z", blockerClearedAt: null }, now), false);

  assert.equal(isFailedTurnRetryPermitted({ failureClass: "quota_exhausted", resetsAt: "2026-12-02T13:00:00.000Z", blockerClearedAt: null }, now), false);
  assert.equal(isFailedTurnRetryPermitted({ failureClass: "quota_exhausted", resetsAt: "2026-12-02T12:00:00.000Z", blockerClearedAt: null }, now), false);
  assert.equal(isFailedTurnRetryPermitted({ failureClass: "quota_exhausted", resetsAt: "2026-12-02T11:59:59.000Z", blockerClearedAt: "2026-12-02T11:50:00.000Z" }, now), true);

  // Any non-retryable blocker flips to retryable once blockerClearedAt is set (re-sign-in, model change, reset session for InputTooLargeError).
  assert.equal(isFailedTurnRetryPermitted({ failureClass: "AuthError", resetsAt: null, blockerClearedAt: "2026-12-02T11:59:00.000Z" }, now), true);
  assert.equal(isFailedTurnRetryPermitted({ failureClass: "InputTooLargeError", resetsAt: null, blockerClearedAt: "2026-12-02T11:59:00.000Z" }, now), true);
});

test("#proj-runtime:#139 projectFailedTurnForViewer collapses account-sensitive classes for outsiders and never carries rawDetail", () => {
  const base = {
    turnId: "11111111-1111-4111-8111-111111111111",
    agentId: "22222222-2222-4222-8222-222222222222",
    serverId: "33333333-3333-4333-8333-333333333333",
    channelId: "44444444-4444-4444-8444-444444444444",
    parentMessageId: null,
    resetsAt: "2026-12-02T15:00:00.000Z",
    partialOutput: false,
    blockerClearedAt: null,
    managerDisplayName: "Tao",
    providerName: "Claude",
    runtimeName: "Claude Code",
    createdAt: "2026-12-02T12:00:00.000Z",
  };
  const now = Date.parse("2026-12-02T12:00:00.000Z");

  for (const sensitiveClass of ACCOUNT_SENSITIVE_FAILED_TURN_CLASSES) {
    const outsider = projectFailedTurnForViewer({ ...base, failureClass: sensitiveClass }, "outsider", now);
    assert.equal(outsider.failureClass, FAILED_TURN_OUTSIDER_COLLAPSED_CLASS, sensitiveClass);
    assert.equal(outsider.resetsAt, null);
    assert.equal(outsider.canManage, false);
    assert.equal(outsider.managerDisplayName, null);
    assert.equal(outsider.providerName, null);
    assert.equal(outsider.runtimeName, null);
    assert.equal("rawDetail" in outsider, false);

    const member = projectFailedTurnForViewer({ ...base, failureClass: sensitiveClass }, "member", now);
    assert.equal(member.failureClass, sensitiveClass);
    assert.equal(member.resetsAt, base.resetsAt);
    assert.equal(member.canManage, false);
    assert.equal(member.managerDisplayName, "Tao");
    assert.equal(member.providerName, "Claude");
    assert.equal(member.runtimeName, "Claude Code");
    assert.equal("rawDetail" in member, false);

    const manager = projectFailedTurnForViewer({ ...base, failureClass: sensitiveClass }, "manager", now);
    assert.equal(manager.failureClass, sensitiveClass);
    assert.equal(manager.canManage, true);
    assert.equal(manager.managerDisplayName, null);
    assert.equal("rawDetail" in manager, false);
  }

  // Non-sensitive classes (e.g. TimeoutError, InputTooLargeError) stay readable for outsiders and keep providerName per design table, without leaking owner name, runtimeName, authKind, or manager actions.
  const outsiderTimeout = projectFailedTurnForViewer({ ...base, failureClass: "TimeoutError", resetsAt: null, authKind: "api_key" }, "outsider", now);
  assert.equal(outsiderTimeout.failureClass, "TimeoutError");
  assert.equal(outsiderTimeout.canRetry, true);
  assert.equal(outsiderTimeout.canManage, false);
  assert.equal(outsiderTimeout.managerDisplayName, null);
  assert.equal(outsiderTimeout.providerName, "Claude");
  assert.equal(outsiderTimeout.runtimeName, null);
  assert.equal(outsiderTimeout.authKind, undefined);

  // authKind is projected for managers and members on AuthError, and never sent to outsiders.
  const managerApiKeyAuth = projectFailedTurnForViewer({ ...base, failureClass: "AuthError", resetsAt: null, authKind: "api_key" }, "manager", now);
  assert.equal(managerApiKeyAuth.authKind, "api_key");
  const memberApiKeyAuth = projectFailedTurnForViewer({ ...base, failureClass: "AuthError", resetsAt: null, authKind: "api_key" }, "member", now);
  assert.equal(memberApiKeyAuth.authKind, "api_key");
  const outsiderAuth = projectFailedTurnForViewer({ ...base, failureClass: "AuthError", resetsAt: null, authKind: "api_key" }, "outsider", now);
  assert.equal(outsiderAuth.failureClass, FAILED_TURN_OUTSIDER_COLLAPSED_CLASS);
  assert.equal(outsiderAuth.authKind, undefined);

  // Once blockerClearedAt is set (e.g. model changed after quota_exhausted), stale resetsAt is omitted so UI doesn't pair a future reset countdown with Retry.
  const managerClearedQuota = projectFailedTurnForViewer({
    ...base,
    failureClass: "quota_exhausted",
    blockerClearedAt: "2026-12-02T12:00:00.000Z",
  }, "manager", now);
  assert.equal(managerClearedQuota.canRetry, true);
  assert.equal(managerClearedQuota.resetsAt, null);

  // Recovery cross-conversation clearing covers account/model blockers only — never InputTooLargeError or transient classes.
  assert.deepEqual([...AGENT_RECOVERY_CLEARED_FAILED_TURN_CLASSES].sort(), [
    "AuthError",
    "BillingError",
    "ModelConfigError",
    "quota_exhausted",
  ]);
});

test("isQuotaAutoResumeEligible admits within-TTL quota_exhausted rows and excludes weekly (>24h), cleared, null-reset, and non-quota rows (#proj-runtime:#151)", () => {
  const createdAt = "2026-12-07T00:00:00.000Z";
  assert.equal(isQuotaAutoResumeEligible({
    failureClass: "quota_exhausted",
    resetsAt: "2026-12-07T05:00:00.000Z",
    createdAt,
    blockerClearedAt: null,
  }), true);
  assert.equal(isQuotaAutoResumeEligible({
    failureClass: "quota_exhausted",
    resetsAt: "2026-12-10T00:00:00.000Z",
    createdAt,
    blockerClearedAt: null,
  }), false);
  assert.equal(isQuotaAutoResumeEligible({
    failureClass: "quota_exhausted",
    resetsAt: "2026-12-07T23:59:30.000Z",
    createdAt,
    blockerClearedAt: null,
  }), false);
  assert.equal(isQuotaAutoResumeEligible({
    failureClass: "quota_exhausted",
    resetsAt: null,
    createdAt,
    blockerClearedAt: null,
  }), false);
  assert.equal(isQuotaAutoResumeEligible({
    failureClass: "quota_exhausted",
    resetsAt: "2026-12-07T05:00:00.000Z",
    createdAt,
    blockerClearedAt: "2026-12-07T01:00:00.000Z",
  }), false);
  assert.equal(isQuotaAutoResumeEligible({
    failureClass: "RateLimitError",
    resetsAt: "2026-12-07T05:00:00.000Z",
    createdAt,
    blockerClearedAt: null,
  }), false);
});
