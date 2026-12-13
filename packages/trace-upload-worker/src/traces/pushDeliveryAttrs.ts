// Receipt-side validation and sanitization for end-to-end mobile push delivery
// observability events (`mobile.push.received`, `mobile.push.presented`,
// `mobile.push.opened`; #proj-mobile:#405).
//
// Invariants (Tenny #2 & review b21972ec, AndyLok review 5ff26a7f):
// - `delivery_id` is echoed back by mobile clients from the server-minted random
//   UUID carried in sampled push payloads. Arbitrary client strings must never
//   reach `otel.logs`: any `mobile.push.*` event whose `delivery_id` is missing
//   or fails strict UUID format validation is dropped completely (returns null).
// - Valid `delivery_id` values are normalized to lowercase.
// - Strict attribute allowlist for `mobile.push.*`: starts from an empty object
//   and retains ONLY the channel-standard metadata (`clientPlatform`,
//   `appVersion`, `app_build`, `releaseSha`, `deploymentEnv`, `tabId`,
//   `webAssetId`) plus the contract attributes for that specific event family.
//   Any unknown or free-text attribute is dropped so it can never enter logs.
// - Unrelated web/mobile events carrying a `delivery_id` key have that attribute
//   stripped so arbitrary strings cannot be smuggled under `delivery_id`.
// - `mobile.badge.reconciled` (badge accuracy, #proj-o11y:#55) is not a
//   `mobile.push.*` event and carries no `delivery_id` (one per foreground,
//   unsampled): it is admitted without one, under the same strict allowlist
//   (channel metadata, the common mobile attrs, its own ints / enums / bool).
import type { LocalEventRecord } from "./otlp";

export const MOBILE_PUSH_DELIVERY_EVENTS: ReadonlySet<string> = new Set([
  "mobile.push.received",
  "mobile.push.presented",
  "mobile.push.opened",
]);

const DELIVERY_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OS_VERSION_RE = /^[0-9a-zA-Z._-]{1,16}$/;
const CHANNEL_META_TOKEN_RE = /^[0-9a-zA-Z._:+/@-]{1,64}$/;

const ALLOWED_CLIENT_PLATFORMS: ReadonlySet<string> = new Set([
  "android",
  "ios",
  "ohos",
  "harmonyos",
  "web",
  "mobile_web",
  "pwa",
  "desktop_app",
]);

const CHANNEL_STRING_META_KEYS = [
  "appVersion",
  "app_build",
  "releaseSha",
  "deploymentEnv",
  "tabId",
  "webAssetId",
] as const;

const ALLOWED_TRANSPORTS: ReadonlySet<string> = new Set(["fcm", "apns", "mobile_socket"]);

const ALLOWED_MANUFACTURERS: ReadonlySet<string> = new Set([
  "apple",
  "huawei",
  "honor",
  "xiaomi",
  "redmi",
  "oppo",
  "oneplus",
  "realme",
  "vivo",
  "iqoo",
  "samsung",
  "google",
  "meizu",
  "zte",
  "nubia",
  "motorola",
  "sony",
  "other",
]);

const ALLOWED_APP_STATES: ReadonlySet<string> = new Set([
  "foreground",
  "background",
  "cold_start",
]);

const ALLOWED_SUPPRESS_REASONS: ReadonlySet<string> = new Set([
  "permission_off",
  "alerts_disabled",
  "channel_muted",
  "dnd",
  "foreground_suppressed",
  "visible_conversation",
  "dedup",
  "retracted",
  "remote_push_active",
  "phone_alert_false",
  "post_failed",
  "unknown",
]);

const ALLOWED_OPEN_SURFACES: ReadonlySet<string> = new Set([
  "system_tray",
  "in_app_banner",
]);

const ALLOWED_PUSH_CATEGORIES: ReadonlySet<string> = new Set([
  "dm",
  "mention",
  "channel",
  "thread",
  "task",
  "reminder",
  "system_notice",
  "test",
  "other",
]);

const ALLOWED_CLOCK_SOURCES: ReadonlySet<string> = new Set([
  "server_time",
  "http_date",
]);

const MAX_CLOCK_OFFSET_MS = 86_400_000;

export const MOBILE_BADGE_RECONCILED_EVENT = "mobile.badge.reconciled";

const ALLOWED_BADGE_SOURCES: ReadonlySet<string> = new Set(["alert", "sync", "retract", "app", "realtime", "http"]);
const ALLOWED_LAUNCHES: ReadonlySet<string> = new Set(["cold", "warm"]);
const BADGE_RECONCILED_INT_KEYS = [
  "icon_badge_before",
  "activity_total",
  "last_badge_age_ms",
  "occurred_at_ms",
  "reported_at_ms",
  // Badge SSOT step 1 (#proj-notification:#9 contract §8): ordering, iOS raw-badge gap, stale drops, read holds.
  "applied_computed_at",
  "server_computed_at",
  "last_written_badge",
  "ms_since_last_push",
  "stale_dropped_alert",
  "stale_dropped_sync",
  "stale_dropped_retract",
  "stale_dropped_realtime",
  "stale_dropped_http",
  "snapshot_read_seq",
  "local_read_seq",
  "read_seq_behind_servers",
  "held_servers",
  "hold_expired",
  "hold_expired_age_ms",
  "read_seq_regressed",
  // Mobile 1.34 (#proj-notification:84d907bd): sampled before the snapshot is applied, plus why a zero is a zero.
  "holds_released_by_snapshot",
  "read_seq_headers_seen",
  "snapshot_read_seq_max",
] as const;
/** `version_gap_ms = server_computed_at - applied_computed_at`: signed, bounded to one day. */
const MAX_VERSION_GAP_MS = 86_400_000;
/** `delta = icon_badge_before - activity_total`: signed, bounded well past the server's 9 999 badge cap. */
const MAX_BADGE_DELTA = 1_000_000;
const OPENED_INT_KEYS = ["landing_unread", "push_age_ms", "badge_at_open"] as const;
const OPENED_BOOL_KEYS = ["landing_load_ok", "read_before_open"] as const;

const COMMON_INT_KEYS = [
  "occurred_at_ms",
  "reported_at_ms",
  "buffer_dropped_count",
  "clock_rtt_ms",
] as const;
const PRESENTED_BOOL_KEYS = ["presented", "dnd_active", "inferred_from_center"] as const;

export function normalizeMobilePushDeliveryId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (!DELIVERY_ID_UUID_RE.test(value)) return null;
  return value.toLowerCase();
}

function sanitizeClosedEnum(
  value: unknown,
  allowed: ReadonlySet<string>,
  fallback?: string,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (allowed.has(normalized)) return normalized;
  return fallback && normalized.length > 0 ? fallback : undefined;
}

function sanitizeNonNegativeSafeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value === 0 ? 0 : value;
}

function sanitizeBoundedSignedSafeInt(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value === 0 ? 0 : value;
}

/** Channel-standard metadata added by the web/mobile client trace pipeline. */
function copyChannelMeta(attrs: Record<string, unknown>, cleaned: Record<string, unknown>): void {
  const clientPlatform = sanitizeClosedEnum(attrs.clientPlatform, ALLOWED_CLIENT_PLATFORMS);
  if (clientPlatform !== undefined) cleaned.clientPlatform = clientPlatform;
  for (const key of CHANNEL_STRING_META_KEYS) {
    const raw = attrs[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (CHANNEL_META_TOKEN_RE.test(trimmed)) cleaned[key] = trimmed;
    }
  }
}

function copyOsVersionAndAppState(attrs: Record<string, unknown>, cleaned: Record<string, unknown>): void {
  const appState = sanitizeClosedEnum(attrs.app_state, ALLOWED_APP_STATES);
  if (appState !== undefined) cleaned.app_state = appState;
  if (typeof attrs.os_version === "string" && OS_VERSION_RE.test(attrs.os_version.trim())) {
    cleaned.os_version = attrs.os_version.trim();
  } else if (
    typeof attrs.os_version === "number" &&
    Number.isSafeInteger(attrs.os_version) &&
    attrs.os_version >= 0 &&
    attrs.os_version <= 9999
  ) {
    cleaned.os_version = String(attrs.os_version);
  }
}

function sanitizeBadgeReconciledEvent(record: LocalEventRecord): LocalEventRecord {
  const attrs = (record.attrs ?? {}) as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  copyChannelMeta(attrs, cleaned);
  copyOsVersionAndAppState(attrs, cleaned);
  for (const key of BADGE_RECONCILED_INT_KEYS) {
    const valid = sanitizeNonNegativeSafeInt(attrs[key]);
    if (valid !== undefined) cleaned[key] = valid;
  }
  const delta = sanitizeBoundedSignedSafeInt(attrs.delta, -MAX_BADGE_DELTA, MAX_BADGE_DELTA);
  if (delta !== undefined) cleaned.delta = delta;
  const versionGap = sanitizeBoundedSignedSafeInt(attrs.version_gap_ms, -MAX_VERSION_GAP_MS, MAX_VERSION_GAP_MS);
  if (versionGap !== undefined) cleaned.version_gap_ms = versionGap;
  const source = sanitizeClosedEnum(attrs.last_badge_source, ALLOWED_BADGE_SOURCES);
  if (source !== undefined) cleaned.last_badge_source = source;
  const launch = sanitizeClosedEnum(attrs.launch, ALLOWED_LAUNCHES);
  if (launch !== undefined) cleaned.launch = launch;
  if (typeof attrs.sync_ok === "boolean") cleaned.sync_ok = attrs.sync_ok;
  if (typeof attrs.active_in_snapshot === "boolean") cleaned.active_in_snapshot = attrs.active_in_snapshot;
  return { ...record, attrs: cleaned as LocalEventRecord["attrs"] };
}

/**
 * Validates and allowlist-sanitizes `mobile.push.*` delivery events, returning
 * `null` when a `mobile.push.*` event lacks a valid UUID `delivery_id` (so the
 * caller drops the record). Strips `delivery_id` from unrelated events.
 */
export function sanitizeMobilePushDeliveryEvent(record: LocalEventRecord): LocalEventRecord | null {
  const attrs = record.attrs;
  if (record.name === MOBILE_BADGE_RECONCILED_EVENT) return sanitizeBadgeReconciledEvent(record);
  if (!MOBILE_PUSH_DELIVERY_EVENTS.has(record.name)) {
    if (!attrs || !("delivery_id" in attrs)) return record;
    const kept = { ...attrs };
    delete kept.delivery_id;
    return { ...record, attrs: kept };
  }

  if (!attrs) return null;
  const deliveryId = normalizeMobilePushDeliveryId(attrs.delivery_id);
  if (deliveryId === null) return null;

  const cleaned: Record<string, unknown> = { delivery_id: deliveryId };

  copyChannelMeta(attrs, cleaned);

  // Common push delivery contract attributes.
  const transport = sanitizeClosedEnum(attrs.transport, ALLOWED_TRANSPORTS);
  if (transport !== undefined) cleaned.transport = transport;

  const manufacturer = sanitizeClosedEnum(attrs.manufacturer, ALLOWED_MANUFACTURERS, "other");
  if (manufacturer !== undefined) cleaned.manufacturer = manufacturer;

  copyOsVersionAndAppState(attrs, cleaned);

  if (typeof attrs.gms_available === "boolean") {
    cleaned.gms_available = attrs.gms_available;
  }

  for (const key of COMMON_INT_KEYS) {
    const valid = sanitizeNonNegativeSafeInt(attrs[key]);
    if (valid !== undefined) cleaned[key] = valid;
  }

  // Drop out-of-range clock offsets rather than clamping so genuine ±24h drift
  // remains distinguishable from discarded outliers.
  const clockOffsetMs = sanitizeBoundedSignedSafeInt(
    attrs.clock_offset_ms,
    -MAX_CLOCK_OFFSET_MS,
    MAX_CLOCK_OFFSET_MS,
  );
  if (clockOffsetMs !== undefined) cleaned.clock_offset_ms = clockOffsetMs;

  const clockSource = sanitizeClosedEnum(attrs.clock_source, ALLOWED_CLOCK_SOURCES);
  if (clockSource !== undefined) cleaned.clock_source = clockSource;

  // Event-specific contract attributes.
  if (record.name === "mobile.push.received") {
    const pushCategory = sanitizeClosedEnum(attrs.push_category, ALLOWED_PUSH_CATEGORIES, "other");
    if (pushCategory !== undefined) cleaned.push_category = pushCategory;
  } else if (record.name === "mobile.push.presented") {
    for (const key of PRESENTED_BOOL_KEYS) {
      if (typeof attrs[key] === "boolean") cleaned[key] = attrs[key];
    }
    const suppressReason = sanitizeClosedEnum(attrs.suppress_reason, ALLOWED_SUPPRESS_REASONS, "unknown");
    if (suppressReason !== undefined) cleaned.suppress_reason = suppressReason;
  } else if (record.name === "mobile.push.opened") {
    const openSurface = sanitizeClosedEnum(attrs.open_surface, ALLOWED_OPEN_SURFACES);
    if (openSurface !== undefined) cleaned.open_surface = openSurface;
    // Badge accuracy, case 2 (#proj-o11y:#55): what the tap landed on.
    for (const key of OPENED_INT_KEYS) {
      const valid = sanitizeNonNegativeSafeInt(attrs[key]);
      if (valid !== undefined) cleaned[key] = valid;
    }
    for (const key of OPENED_BOOL_KEYS) {
      if (typeof attrs[key] === "boolean") cleaned[key] = attrs[key];
    }
  }

  return { ...record, attrs: cleaned as LocalEventRecord["attrs"] };
}
