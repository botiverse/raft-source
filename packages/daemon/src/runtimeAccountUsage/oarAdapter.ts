import { createHash } from "node:crypto";

import type { AccountUsageSnapshot, AccountUsageWindow } from "@botiverse/oar";

import {
  RUNTIME_ACCOUNT_USAGE_CREDITS_BALANCE_PATTERN,
  RUNTIME_ACCOUNT_USAGE_PROTOCOL_VERSION,
  RUNTIME_ACCOUNT_USAGE_TEMPORARILY_UNAVAILABLE_CODE,
  RUNTIME_LIMIT_RESETS_AVAILABLE_MAX,
  isPlausibleUsageResetAt,
  isRuntimeAccountUsageUnsupportedReason,
  maskRuntimeAccountEmail,
  type RuntimeAccountUsageAccount,
  type RuntimeAccountUsageHealth,
  type RuntimeAccountUsageProvider,
  type RuntimeAccountUsageSnapshot,
  type RuntimeAccountUsageWindowScope,
} from "@botiverse/raft-shared";
import { claudeModelQuotaPool, claudeStructuredWindowName, claudeWindowAppliesToModel, type ClaudeFullModelWindow } from "../claudeModelQuota";
import { providerLimitReportedResetInMs } from "../runtimeErrorDeliveryPolicy";

export type OarAccountUsageSnapshot = AccountUsageSnapshot;

/** #proj-runtime:#98: periodic fallback interval for re-checking account usage while messages wait on a long `quota_exhausted` hold. */
export const QUOTA_HOLD_RECHECK_INTERVAL_MS = 30 * 60_000;
/** #proj-runtime:#98: per-credential anti-burst cooldown when an incoming delivery triggers an immediate account-usage re-check. */
export const QUOTA_HOLD_RECHECK_ON_DELIVERY_COOLDOWN_MS = 60_000;

/**
 * #proj-runtime:#75 / #proj-runtime:#95: the latest reset of the account-level
 * windows (no scope, or `account`) at 100%, when each full window reports one
 * in the future within `PROVIDER_LIMIT_RESET_MAX_AHEAD_MS`
 * (`providerLimitReportedResetInMs`). Undefined otherwise: no full window, a
 * full window without a usable reset, or no reading.
 * #proj-runtime:#102: with `scope.modelWindow` (the Claude window the agent's
 * model draws on, `claudeModelWindowName`), that model's own windows count too.
 */
export function fullWindowsResetAt(snapshot: AccountUsageSnapshot, nowMs: number, scope: AccountUsageQuotaScope = {}): string | undefined {
  if (snapshot.kind !== "available") return undefined;
  // A model's or a model group's window limits that model, not the sign-in's other agents.
  const full = snapshot.windows.filter((window) => window.usedRatio >= 1 && windowLimitsAgent(window, scope));
  if (full.length === 0) return undefined;
  let latest: { at: string; ms: number } | undefined;
  for (const window of full) {
    if (!window.resetsAt || providerLimitReportedResetInMs({ kind: "quota_exhausted", resetsAt: window.resetsAt }, nowMs) === undefined) return undefined;
    const ms = Date.parse(window.resetsAt);
    if (!latest || ms > latest.ms) latest = { at: new Date(ms).toISOString(), ms };
  }
  return latest?.at;
}

/**
 * #proj-runtime:#98: account-level quota state derived from a live usage
 * snapshot for re-checking long `quota_exhausted` holds.
 * - `clear`: snapshot is usable, not `rateLimited`, has at least one valid
 *   account-level window, and none of them is at 100%.
 * - `exhausted`: `rateLimited` or at least one account-level window is at 100%
 *   (with `resetsAt` when every full window carries a usable future reset).
 * - `unusable`: snapshot failed, unavailable, reauth-required, unreadable, or
 *   carries no account-level windows (e.g., model-group-only runtimes) — never
 *   release a hold on an unusable reading.
 */
/**
 * #proj-runtime:#102: whose quota a reading is classified for. `modelWindow`:
 * the Claude per-model window the agent's model draws on ("Fable"); the
 * windows that limit that agent are then the account-level ones and that
 * model's. Absent: the account-level ones only, and another full window makes
 * the reading unusable (the agent's model is not known).
 */
export interface AccountUsageQuotaScope {
  modelWindow?: string;
}

function windowLimitsAgent(window: AccountUsageWindow, scope: AccountUsageQuotaScope): boolean {
  if (!window.scope || window.scope.kind === "account") return true;
  return scope.modelWindow !== undefined && claudeWindowAppliesToModel(window, scope.modelWindow);
}

export type AccountUsageQuotaStatus =
  | { kind: "clear" }
  | { kind: "exhausted"; fullWindowCount: number; resetsAt?: string }
  | { kind: "unusable" };

export function accountUsageQuotaStatus(snapshot: AccountUsageSnapshot, nowMs: number, scope: AccountUsageQuotaScope = {}): AccountUsageQuotaStatus {
  if (snapshot.kind !== "available") return { kind: "unusable" };
  const accountWindows = snapshot.windows.filter((window) => !window.scope || window.scope.kind === "account");
  if (accountWindows.length === 0) return { kind: "unusable" };
  for (const window of snapshot.windows) {
    if (typeof window.usedRatio !== "number" || !Number.isFinite(window.usedRatio) || window.usedRatio < 0) {
      return { kind: "unusable" };
    }
  }
  const full = snapshot.windows.filter((window) => window.usedRatio >= 1 && windowLimitsAgent(window, scope));
  if (snapshot.rateLimited === true || full.length > 0) {
    const resetsAt = full.length > 0 ? fullWindowsResetAt(snapshot, nowMs, scope) : undefined;
    return { kind: "exhausted", fullWindowCount: full.length, ...(resetsAt ? { resetsAt } : {}) };
  }
  // Never declare whole-account quota clear while a model-scoped window (e.g.
  // Claude `seven_day_sonnet`, Codex model bucket) is still at 100%, unless
  // the agent's own model is known and that window is another model's
  // (#proj-runtime:#102: it limits only that model's agents).
  const nonAccountFull = snapshot.windows.some((window) => window.scope && window.scope.kind !== "account" && window.usedRatio >= 1);
  if (nonAccountFull && scope.modelWindow === undefined) return { kind: "unusable" };
  return { kind: "clear" };
}

/**
 * A Claude usage reading whose account-level windows have room (usable, not
 * `rateLimited`, at least one account-level window, none at 100%, every
 * ratio readable), with the per-model windows that are full (#proj-runtime:#102).
 * Undefined when the reading cannot say the account has room, or a full
 * window is not one Claude model's: then nothing is re-scoped.
 */
export function claudeModelScopedReading(snapshot: AccountUsageSnapshot, nowMs: number): { fullModelWindows: ClaudeFullModelWindow[] } | undefined {
  if (snapshot.kind !== "available" || snapshot.rateLimited === true) return undefined;
  for (const window of snapshot.windows) {
    if (typeof window.usedRatio !== "number" || !Number.isFinite(window.usedRatio) || window.usedRatio < 0) return undefined;
  }
  const accountWindows = snapshot.windows.filter((window) => !window.scope || window.scope.kind === "account");
  if (accountWindows.length === 0 || accountWindows.some((window) => window.usedRatio >= 1)) return undefined;
  const byPool = new Map<string, ClaudeFullModelWindow>();
  for (const window of snapshot.windows) {
    if (!window.scope || window.scope.kind === "account" || window.usedRatio < 1) continue;
    // A full window this daemon cannot tie to one model (a group, an unknown name): nothing is re-scoped.
    // The window's own name, as given (#proj-runtime:#102: no family table, a new model is scoped too).
    const name = window.scope.kind === "model" ? claudeStructuredWindowName(window.scope.name) : undefined;
    if (!name) return undefined;
    const pool = claudeModelQuotaPool(name);
    const resetsAt = window.resetsAt && providerLimitReportedResetInMs({ kind: "quota_exhausted", resetsAt: window.resetsAt }, nowMs) !== undefined
      ? new Date(Date.parse(window.resetsAt)).toISOString()
      : undefined;
    const previous = byPool.get(pool);
    // Two windows for one model: the later reset holds it.
    if (previous && (!resetsAt || (previous.resetsAt !== undefined && Date.parse(previous.resetsAt) >= Date.parse(resetsAt)))) continue;
    byPool.set(pool, { name, pool, ...(resetsAt ? { resetsAt } : {}) });
  }
  return { fullModelWindows: [...byPool.values()] };
}

/**
 * Same account-level quota classification on the wire `RuntimeAccountUsageSnapshot`
 * returned by the daemon's collector (e.g., after a web Usage refresh or limit-reset
 * redeem). Reads only the default shared account (`account.agentIds === undefined`).
 */
export function wireAccountUsageQuotaStatus(snapshot: RuntimeAccountUsageSnapshot, nowMs: number): AccountUsageQuotaStatus {
  const account = snapshot.accounts.find((entry) => entry.agentIds === undefined);
  return account ? wireAccountQuotaStatus(account, nowMs) : { kind: "unusable" };
}

/** The same classification for one account of the snapshot (the default one, or an agents' own account folder). */
export function wireAccountQuotaStatus(account: RuntimeAccountUsageAccount, nowMs: number): AccountUsageQuotaStatus {
  if ((account.health !== "ok" && account.health !== "rate_limited") || account.parseErrorCode) {
    return { kind: "unusable" };
  }
  const accountWindows = account.windows.filter((window) => !window.scope || window.scope.kind === "account");
  if (accountWindows.length === 0) return { kind: "unusable" };
  for (const window of account.windows) {
    if (window.status === "parse_unavailable") return { kind: "unusable" };
    if (typeof window.usedRatio !== "number" || !Number.isFinite(window.usedRatio) || window.usedRatio < 0) {
      return { kind: "unusable" };
    }
  }
  const full = accountWindows.filter((window) => window.status === "limit_reached" || (typeof window.usedRatio === "number" && window.usedRatio >= 1));
  if (account.health === "rate_limited" || full.length > 0) {
    let latest: { at: string; ms: number } | undefined;
    let allUsable = full.length > 0;
    for (const window of full) {
      if (!window.resetsAt || providerLimitReportedResetInMs({ kind: "quota_exhausted", resetsAt: window.resetsAt }, nowMs) === undefined) {
        allUsable = false;
        break;
      }
      const ms = Date.parse(window.resetsAt);
      if (!latest || ms > latest.ms) latest = { at: new Date(ms).toISOString(), ms };
    }
    return { kind: "exhausted", fullWindowCount: full.length, ...(allUsable && latest ? { resetsAt: latest.at } : {}) };
  }
  const nonAccountFull = account.windows.some(
    (window) => window.scope && window.scope.kind !== "account" && (window.status === "limit_reached" || (typeof window.usedRatio === "number" && window.usedRatio >= 1)),
  );
  if (nonAccountFull) return { kind: "unusable" };
  return { kind: "clear" };
}

const STALE_AFTER_MS = 30 * 60 * 1_000;
/**
 * The wire schema caps an account at 12 windows. A provider may legitimately
 * report more; when it does, the reading is not representable and we say so.
 * Keeping the first 12 would emit a well-formed snapshot that silently
 * understates usage, which is indistinguishable from a real reading.
 */
const MAX_WIRE_WINDOWS = 12;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function safeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return undefined;
  return CONTROL_CHARS.test(trimmed) ? undefined : trimmed;
}

/**
 * Remembered identity from OAR's `lastAccount` on `reauth_required` /
 * `unavailable`: masks email at the boundary and only falls back to
 * `displayName` when no masked email is present (same rule as `available`).
 */
function lastAccountIdentity(
  lastAccount: { readonly email?: string; readonly displayName?: string } | undefined,
): { maskedLabel?: string; displayName?: string } {
  if (!lastAccount) return {};
  const maskedLabel = maskRuntimeAccountEmail(lastAccount.email);
  const displayName = maskedLabel ? undefined : safeLabel(lastAccount.displayName);
  return {
    ...(maskedLabel ? { maskedLabel } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

function accountKeyFor(provider: RuntimeAccountUsageProvider, localAccountSlot: string): string {
  return createHash("sha256").update(`${provider}\u0000${localAccountSlot}`).digest("hex");
}

function windowId(label: string, index: number): string {
  const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
  return `w${index}_${suffix}`;
}

/** OAR's count of limit resets, when it is one the wire schema can carry. */
function limitResetsAvailableOf(snapshot: Extract<OarAccountUsageSnapshot, { kind: "available" }>): number | undefined {
  const available = snapshot.limitResets?.available;
  return typeof available === "number" && Number.isInteger(available) && available >= 0 && available <= RUNTIME_LIMIT_RESETS_AVAILABLE_MAX
    ? available
    : undefined;
}

/**
 * OAR's extra usage credits (Codex), forwarded: `available` and `unlimited`
 * as read, `balance` only when it is a number string the wire carries (it is
 * dropped otherwise, never the credits). Sent to a server that reads it only
 * (the daemon strips it otherwise, SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_CREDITS_V1).
 */
function creditsOf(snapshot: Extract<OarAccountUsageSnapshot, { kind: "available" }>): RuntimeAccountUsageAccount["credits"] {
  const credits = snapshot.credits;
  if (!credits || typeof credits.available !== "boolean") return undefined;
  const balance = typeof credits.balance === "string" ? credits.balance.trim() : undefined;
  return {
    available: credits.available,
    ...(typeof credits.unlimited === "boolean" ? { unlimited: credits.unlimited } : {}),
    ...(balance !== undefined && RUNTIME_ACCOUNT_USAGE_CREDITS_BALANCE_PATTERN.test(balance) ? { balance } : {}),
  };
}

/**
 * OAR's window scope, forwarded unchanged (a model's or a group of models'
 * name only when it is a label the wire carries). Absent stays absent:
 * unknown, not the account. Sent to a server that reads it only (the daemon
 * strips it otherwise, SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V1;
 * a `models` one needs ..._V2).
 */
function scopeOf(window: AccountUsageWindow): RuntimeAccountUsageWindowScope | undefined {
  const scope = window.scope;
  if (!scope) return undefined;
  switch (scope.kind) {
    case "account":
      return { kind: "account" };
    case "model":
    case "models": {
      const name = safeLabel(scope.name);
      return name ? { kind: scope.kind, name } : undefined;
    }
  }
}

/** A window's reset as an ISO instant; undefined when absent or not a real one (Antigravity's epoch for "nothing to reset"). */
function resetOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string" || !isPlausibleUsageResetAt(value)) return undefined;
  return new Date(Date.parse(value)).toISOString();
}

/** Mask identity and validate OAR measurements at the Computer/server boundary. */
export function projectOarAccountUsageSnapshot(input: {
  provider: RuntimeAccountUsageProvider;
  snapshot: OarAccountUsageSnapshot;
  localAccountSlot: string;
  collectorVersion: string;
  observedAtMs: number;
}): RuntimeAccountUsageSnapshot {
  const { provider, snapshot } = input;
  const accountKey = accountKeyFor(provider, input.localAccountSlot);
  const base = {
    protocolVersion: RUNTIME_ACCOUNT_USAGE_PROTOCOL_VERSION,
    provider,
    collectedAt: new Date(input.observedAtMs).toISOString(),
    staleAfter: new Date(input.observedAtMs + STALE_AFTER_MS).toISOString(),
    collectorVersion: input.collectorVersion,
  };

  if (snapshot.kind === "unsupported") {
    // No windows: the schema forbids them. The reason says why (OAR's code;
    // one Raft does not know reads as a plain `unsupported`).
    const unsupportedReason = isRuntimeAccountUsageUnsupportedReason(snapshot.reason) ? snapshot.reason : undefined;
    return { ...base, accounts: [{ accountKey, health: "unsupported", ...(unsupportedReason ? { unsupportedReason } : {}), windows: [] }] };
  }

  if (snapshot.kind === "reauth_required") {
    // An empty list is the only honest reading: we hold no usage measurement at all.
    return { ...base, accounts: [{ accountKey, ...lastAccountIdentity(snapshot.lastAccount), health: "reauth_required", windows: [] }] };
  }

  if (snapshot.kind === "unavailable") {
    // Not read this time, read again later (Kimi: an expired access token
    // Kimi Code has not refreshed yet). Neither a failure nor zero usage:
    // one unreadable window with the code the web words as "temporarily
    // unavailable".
    return {
      ...base,
      accounts: [{
        accountKey,
        ...lastAccountIdentity(snapshot.lastAccount),
        health: "ok",
        parseErrorCode: RUNTIME_ACCOUNT_USAGE_TEMPORARILY_UNAVAILABLE_CODE,
        windows: [{ id: windowId("Usage limit", 0), label: "Usage limit", status: "parse_unavailable" }],
      }],
    };
  }

  const maskedLabel = maskRuntimeAccountEmail(snapshot.email);
  const planLabel = safeLabel(snapshot.plan);
  // Only sent when there is no masked email: the UI would not show it, and a
  // server that predates the field rejects the whole snapshot (strict parse), so
  // email-identified accounts must never carry it.
  const displayName = maskedLabel ? undefined : safeLabel(snapshot.displayName);
  // Sent to a server that reads it only (the daemon strips it otherwise,
  // SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_LIMIT_RESETS_V1).
  const limitResetsAvailable = limitResetsAvailableOf(snapshot);
  const credits = creditsOf(snapshot);
  let sawUnreadableRatio = false;

  const windows = snapshot.windows.map((window, index) => {
    const label = safeLabel(window.label) ?? "Usage limit";
    const id = windowId(label, index);
    const scope = scopeOf(window);
    const ratio = window.usedRatio;
    const usable = typeof ratio === "number" && Number.isFinite(ratio) && ratio >= 0 && ratio <= 1;
    if (!usable) {
      sawUnreadableRatio = true;
      return { id, label, status: "parse_unavailable" as const, ...(scope ? { scope } : {}) };
    }
    const resetsAt = resetOrUndefined(window.resetsAt);
    return {
      id,
      label,
      status: ratio >= 1 ? ("limit_reached" as const) : ("ok" as const),
      usedRatio: Number(ratio.toFixed(6)),
      ...(resetsAt ? { resetsAt } : {}),
      ...(scope ? { scope } : {}),
    };
  });

  if (windows.length > MAX_WIRE_WINDOWS) {
    // Not representable on the wire: report an explicit failure with no
    // windows rather than a truncated reading that would look successful.
    return {
      ...base,
      accounts: [{
        accountKey,
        ...(maskedLabel ? { maskedLabel } : {}),
        ...(planLabel ? { planLabel } : {}),
        ...(displayName ? { displayName } : {}),
        health: "error",
        windows: [],
      }],
    };
  }

  const health: RuntimeAccountUsageHealth = snapshot.rateLimited ? "rate_limited" : "ok";
  return {
    ...base,
    accounts: [{
      accountKey,
      ...(maskedLabel ? { maskedLabel } : {}),
      ...(planLabel ? { planLabel } : {}),
      ...(displayName ? { displayName } : {}),
      health,
      ...(limitResetsAvailable !== undefined ? { limitResetsAvailable } : {}),
      ...(credits ? { credits } : {}),
      ...(sawUnreadableRatio ? { parseErrorCode: "oar_window_ratio_unreadable" } : {}),
      windows,
    }],
  };
}

/**
 * Failure projection. A read that threw, timed out, or returned an unusable
 * payload becomes an explicit `error` account with NO windows — never a
 * zero-usage reading. Consumers must be able to tell "we did not learn the
 * usage" apart from "usage is zero".
 */
export function projectOarAccountUsageFailure(input: {
  provider: RuntimeAccountUsageProvider;
  localAccountSlot: string;
  collectorVersion: string;
  observedAtMs: number;
}): RuntimeAccountUsageSnapshot {
  return {
    protocolVersion: RUNTIME_ACCOUNT_USAGE_PROTOCOL_VERSION,
    provider: input.provider,
    collectedAt: new Date(input.observedAtMs).toISOString(),
    staleAfter: new Date(input.observedAtMs + STALE_AFTER_MS).toISOString(),
    collectorVersion: input.collectorVersion,
    accounts: [{
      accountKey: accountKeyFor(input.provider, input.localAccountSlot),
      health: "error",
      windows: [],
    }],
  };
}
